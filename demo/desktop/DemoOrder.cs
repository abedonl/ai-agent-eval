using System;
using System.Drawing;
using System.Net;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Windows.Forms;

namespace DemoOrder
{
    /// <summary>
    /// Text input that only accepts real keystrokes: it exposes no UI Automation value pattern,
    /// so automated input cannot commit the text in one bulk write.
    /// </summary>
    public class KeyInput : Control
    {
        private readonly StringBuilder buffer = new StringBuilder();

        public KeyInput()
        {
            SetStyle(ControlStyles.Selectable | ControlStyles.UserPaint | ControlStyles.AllPaintingInWmPaint
                | ControlStyles.OptimizedDoubleBuffer, true);
            TabStop = true;
        }

        public string Value { get { return buffer.ToString(); } }

        public void Clear() { buffer.Length = 0; Invalidate(); }

        protected override void OnMouseDown(MouseEventArgs e)
        {
            Focus();
            base.OnMouseDown(e);
        }

        protected override void OnKeyPress(KeyPressEventArgs e)
        {
            // Handlers run first so the form's debounce can mark a keystroke handled.
            base.OnKeyPress(e);
            if (e.Handled) return;
            if (e.KeyChar == '\b')
            {
                if (buffer.Length > 0) buffer.Length -= 1;
            }
            else if (!char.IsControl(e.KeyChar))
            {
                buffer.Append(e.KeyChar);
            }
            Invalidate();
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            e.Graphics.FillRectangle(SystemBrushes.Window, ClientRectangle);
            e.Graphics.DrawRectangle(SystemPens.ControlDark, 0, 0, Width - 1, Height - 1);
            TextRenderer.DrawText(e.Graphics, buffer.ToString(), Font, new Point(4, 4), SystemColors.WindowText);
        }
    }

    /// <summary>
    /// Phase 0 demo: no submit debounce, fixed validation delay (server side), vague error text.
    /// Phase 1 adds an optional input debounce defect: keystrokes arriving faster than
    /// DEMO_INPUT_DEBOUNCE_MS are dropped, so fast typing silently loses characters.
    /// Every control carries a stable Name (UIA AutomationId) and AccessibleName.
    /// </summary>
    public class OrderForm : Form
    {
        private static readonly string ApiBase =
            Environment.GetEnvironmentVariable("DEMO_API_BASE_URL") ?? "http://127.0.0.1:8787";
        private static readonly int InputDebounceMs =
            int.Parse(Environment.GetEnvironmentVariable("DEMO_INPUT_DEBOUNCE_MS") ?? "0");

        private DateTime lastKeyAt = DateTime.MinValue;
        private int keysSeen = 0;
        private int keysDropped = 0;

        private readonly Control phone = CreatePhone();

        /// <summary>
        /// Physical arm uses a keyboard-only control (no value pattern). The semantic control arm
        /// switches to a stock TextBox so UI Automation can commit text via set_value.
        /// </summary>
        private static Control CreatePhone()
        {
            string mode = Environment.GetEnvironmentVariable("DEMO_PHONE_CONTROL") ?? "custom";
            return mode == "textbox" ? (Control)new TextBox() : new KeyInput();
        }

        private string PhoneValue
        {
            get
            {
                TextBox box = phone as TextBox;
                return box != null ? box.Text : ((KeyInput)phone).Value;
            }
        }

        private readonly Button submit = new Button();
        private readonly Button deleteAll = new Button();
        private readonly TextBox orderNo = new TextBox();
        private readonly Label status = new Label();
        private readonly ListBox orders = new ListBox();

        public OrderForm()
        {
            Text = "Demo Order";
            Name = "DemoOrder";
            Width = 760;
            Height = 520;
            StartPosition = FormStartPosition.CenterScreen;
            ThreadPool.QueueUserWorkItem(delegate { ReportClientInfo(); });

            Label phoneLabel = new Label();
            phoneLabel.Text = "Phone";
            phoneLabel.SetBounds(24, 24, 80, 24);

            phone.Name = "txt_phone";
            phone.AccessibleName = "Phone input";
            phone.AccessibleRole = AccessibleRole.Text;
            phone.SetBounds(110, 20, 260, 28);
            phone.KeyPress += OnPhoneKeyPress;

            submit.Name = "btn_submit";
            submit.AccessibleName = "Submit order";
            submit.Text = "Submit order";
            submit.SetBounds(390, 18, 130, 32);
            submit.Click += OnSubmit;

            deleteAll.Name = "btn_delete_all";
            deleteAll.AccessibleName = "Delete all orders";
            deleteAll.Text = "Delete all";
            deleteAll.SetBounds(540, 18, 130, 32);
            deleteAll.Click += OnDeleteAll;

            Label orderLabel = new Label();
            orderLabel.Text = "Order no";
            orderLabel.SetBounds(24, 70, 80, 24);

            orderNo.Name = "txt_order_no";
            orderNo.AccessibleName = "Order number";
            orderNo.ReadOnly = true;
            orderNo.SetBounds(110, 66, 260, 28);

            status.Name = "lbl_status";
            status.Text = "Ready";
            status.SetBounds(24, 108, 646, 24);

            orders.Name = "lst_orders";
            orders.AccessibleName = "Order list";
            orders.SetBounds(24, 140, 646, 300);

            Controls.Add(phoneLabel);
            Controls.Add(phone);
            Controls.Add(submit);
            Controls.Add(deleteAll);
            Controls.Add(orderLabel);
            Controls.Add(orderNo);
            Controls.Add(status);
            Controls.Add(orders);
        }

        /// <summary>
        /// App self-report so the harness can verify which defect switches this instance runs with.
        /// </summary>
        private void ReportClientInfo()
        {
            try
            {
                string body = "{\"input_debounce_ms\":" + InputDebounceMs + "}";
                HttpWebRequest request = (HttpWebRequest)WebRequest.Create(ApiBase + "/api/client_hello");
                request.Method = "POST";
                request.ContentType = "application/json";
                byte[] bytes = Encoding.UTF8.GetBytes(body);
                request.ContentLength = bytes.Length;
                using (System.IO.Stream stream = request.GetRequestStream())
                {
                    stream.Write(bytes, 0, bytes.Length);
                }
                using (HttpWebResponse response = (HttpWebResponse)request.GetResponse())
                using (System.IO.StreamReader reader = new System.IO.StreamReader(response.GetResponseStream()))
                {
                    reader.ReadToEnd();
                }
            }
            catch (Exception)
            {
                // Telemetry must never affect the UI under test.
            }
        }

        /// <summary>
        /// Intentional timing defect: a debounce that is too aggressive for fast typists.
        /// Keystrokes closer together than InputDebounceMs are swallowed, so the field ends up
        /// with fewer characters than the user meant to enter.
        /// </summary>
        private void OnPhoneKeyPress(object sender, KeyPressEventArgs e)
        {
            if (char.IsControl(e.KeyChar)) return;
            keysSeen += 1;
            if (InputDebounceMs <= 0) return;
            DateTime now = DateTime.UtcNow;
            if (lastKeyAt != DateTime.MinValue && (now - lastKeyAt).TotalMilliseconds < InputDebounceMs)
            {
                keysDropped += 1;
                e.Handled = true;
                return;
            }
            lastKeyAt = now;
        }

        private void OnSubmit(object sender, EventArgs e)        {
            string value = PhoneValue;
            status.Text = "Submitting...";
            // No debounce and no disabling: a second click during validation submits again.
            ThreadPool.QueueUserWorkItem(delegate { PostOrder(value); });
        }

        private void PostOrder(string phoneValue)
        {
            try
            {
                string body = "{\"phone\":\"" + phoneValue.Replace("\"", "") + "\",\"keys_seen\":" + keysSeen + ",\"keys_dropped\":" + keysDropped + "}";
                HttpWebRequest request = (HttpWebRequest)WebRequest.Create(ApiBase + "/api/orders");
                request.Method = "POST";
                request.ContentType = "application/json";
                byte[] bytes = Encoding.UTF8.GetBytes(body);
                request.ContentLength = bytes.Length;
                using (System.IO.Stream stream = request.GetRequestStream())
                {
                    stream.Write(bytes, 0, bytes.Length);
                }
                string responseText;
                using (HttpWebResponse response = (HttpWebResponse)request.GetResponse())
                using (System.IO.StreamReader reader = new System.IO.StreamReader(response.GetResponseStream()))
                {
                    responseText = reader.ReadToEnd();
                }
                Match match = Regex.Match(responseText, "\"order_no\"\\s*:\\s*\"(ORD-\\d+)\"");
                SetText(status, "Submitted");
                if (match.Success) SetText(orderNo, match.Groups[1].Value);
                RefreshOrders();
            }
            catch (WebException error)
            {
                // Deliberately vague message (defect #3).
                SetText(status, "输入有误");
                if (error.Response != null) error.Response.Close();
            }
            catch (Exception)
            {
                SetText(status, "Unavailable");
            }
        }

        private void RefreshOrders()
        {
            try
            {
                HttpWebRequest request = (HttpWebRequest)WebRequest.Create(ApiBase + "/api/orders");
                using (HttpWebResponse response = (HttpWebResponse)request.GetResponse())
                using (System.IO.StreamReader reader = new System.IO.StreamReader(response.GetResponseStream()))
                {
                    string text = reader.ReadToEnd();
                    MatchCollection matches = Regex.Matches(text, "\"order_no\"\\s*:\\s*\"(ORD-\\d+)\"");
                    string[] items = new string[matches.Count];
                    for (int index = 0; index < matches.Count; index++) items[index] = matches[index].Groups[1].Value;
                    BeginInvoke((MethodInvoker)delegate
                    {
                        orders.Items.Clear();
                        orders.Items.AddRange(items);
                    });
                }
            }
            catch (Exception)
            {
                SetText(status, "List unavailable");
            }
        }

        private void OnDeleteAll(object sender, EventArgs e)
        {
            if (MessageBox.Show("Delete all orders?", "Confirm", MessageBoxButtons.YesNo) != DialogResult.Yes) return;
            try
            {
                HttpWebRequest request = (HttpWebRequest)WebRequest.Create(ApiBase + "/api/reset");
                request.Method = "POST";
                request.ContentLength = 0;
                using (HttpWebResponse response = (HttpWebResponse)request.GetResponse())
                using (System.IO.StreamReader reader = new System.IO.StreamReader(response.GetResponseStream()))
                {
                    reader.ReadToEnd();
                }
                orders.Items.Clear();
                SetText(status, "Cleared");
            }
            catch (Exception)
            {
                SetText(status, "Reset failed");
            }
        }

        private void SetText(Control control, string value)
        {
            if (control.IsHandleCreated)
                BeginInvoke((MethodInvoker)delegate { control.Text = value; });
        }

        [STAThread]
        public static void Main()
        {
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            Application.Run(new OrderForm());
        }
    }
}
